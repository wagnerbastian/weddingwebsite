import { NextResponse } from 'next/server';
import pool from '@/lib/db';
import nodemailer from 'nodemailer';
import { getSiteConfig } from '@/lib/config';
import {
    answerParts, carryMeals, menuActive, menuOf, sanitiseEntries,
    type DietaryEntry, type RsvpMenu,
} from '@/lib/dietary';

interface RsvpInput {
    guestName: string;
    attending: boolean;
    guestCount: number;
    /** One answer per attending person, checked; null when the form sent none. */
    entries: DietaryEntry[] | null;
    message: string | null;
    resolvedMembers: { name: string | null; attending: boolean | null }[] | null;
}

/**
 * Validate the body. Everything the form sends is checked for shape here so a
 * hand-built request cannot write a negative headcount, a non-boolean
 * attendance or a JSON-invalid string into the JSONB column.
 */
function parseInput(body: unknown, menu: RsvpMenu): RsvpInput | string {
    if (!body || typeof body !== 'object') return 'Ungültige Anfrage';
    const b = body as Record<string, unknown>;
    const guestName = typeof b.guestName === 'string' ? b.guestName.trim() : '';
    if (!guestName || typeof b.attending !== 'boolean') return 'Pflichtfelder fehlen';
    if (guestName.length > 255) return 'Ein Feld ist zu lang';

    const rawCount = Number(b.guestCount);
    const guestCount = Number.isInteger(rawCount) && rawCount >= 0 ? rawCount : (b.attending ? 1 : 0);

    // Every field typed, and a dish checked against the menu while it is being
    // asked — `sanitiseEntries` says why. Not sent at all stays null.
    const entries = Array.isArray(b.dietaryRestrictions) ? sanitiseEntries(b.dietaryRestrictions, menu) : null;
    if (typeof entries === 'string') return entries;

    const message = typeof b.message === 'string' ? b.message.slice(0, 5000) : null;

    const resolvedMembers = Array.isArray(b.resolvedMembers) && b.resolvedMembers.length
        ? b.resolvedMembers.slice(0, 50).map((m) => {
            const obj = m && typeof m === 'object' ? (m as { name?: unknown; attending?: unknown }) : {};
            return {
                name: typeof obj.name === 'string' ? obj.name.slice(0, 255) : null,
                // Per-person answer. Absent (an older client) stays null rather than
                // becoming a guess — the seating chart treats null as "not answered".
                attending: typeof obj.attending === 'boolean' ? obj.attending : null,
            };
        })
        : null;

    return { guestName, attending: b.attending, guestCount, entries, message, resolvedMembers };
}

/**
 * Save an RSVP for a guest on the list.
 *
 * Both POST and PUT land here and behave the same: the household is identified
 * by the primary guest's name (the one `guest-verification` handed the form),
 * never by a client-supplied id — the old PUT trusted `body.id`, which let
 * anyone overwrite any RSVP by guessing a number. There is one RSVP row per
 * household: a second submission updates the first rather than adding a
 * duplicate that the dashboard would then count twice.
 *
 * A name that is not on the guest list is refused. It used to be inserted into
 * `guest_list` as an invited guest, which meant the public form could grow the
 * guest list without anyone noticing.
 */
async function saveRsvp(input: RsvpInput): Promise<{ id: number; isUpdate: boolean }> {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const guestRow = await client.query(
            `SELECT id, guest_name, party_size FROM guest_list
              WHERE LOWER(TRIM(guest_name)) = LOWER(TRIM($1)) AND invited = true
              ORDER BY id ASC LIMIT 1`,
            [input.guestName],
        );
        if (guestRow.rows.length === 0) {
            throw Object.assign(new Error('not-on-list'), { status: 404 });
        }
        const guest = guestRow.rows[0];
        const maxParty = Number(guest.party_size) || 1;
        if (input.attending && input.guestCount > maxParty) {
            throw Object.assign(new Error(`Die Personenzahl überschreitet das Maximum von ${maxParty}`), { status: 400 });
        }
        const count = input.attending ? Math.max(1, input.guestCount) : 0;

        const existing = await client.query(
            `SELECT id, dietary_restrictions FROM rsvps
              WHERE LOWER(TRIM(guest_name)) = LOWER(TRIM($1)) ORDER BY created_at DESC LIMIT 1`,
            [guest.guest_name],
        );

        let id: number;
        const isUpdate = existing.rows.length > 0;
        // A dish the form did not speak to (the menu was off) is kept from the
        // row being replaced, so editing the message never loses a meal.
        const entries = input.entries
            ? carryMeals(input.entries, isUpdate ? existing.rows[0].dietary_restrictions : null)
            : null;
        const dietaryJson = entries ? JSON.stringify(entries) : null;
        if (isUpdate) {
            id = existing.rows[0].id;
            await client.query(
                `UPDATE rsvps
                    SET attending = $1, number_of_guests = $2,
                        dietary_restrictions = $3, message = $4, updated_at = NOW()
                  WHERE id = $5`,
                [input.attending, count, dietaryJson, input.message, id],
            );
        } else {
            const inserted = await client.query(
                `INSERT INTO rsvps (guest_name, attending, number_of_guests, dietary_restrictions, message)
                 VALUES ($1, $2, $3, $4, $5) RETURNING id`,
                [guest.guest_name, input.attending, count, dietaryJson, input.message],
            );
            id = inserted.rows[0].id;
        }

        // The guest list's own email and phone are the admin's to keep: the form
        // no longer asks for them, so a reply must not write over what is there.
        await client.query(
            `UPDATE guest_list
                SET rsvp_status = $1,
                    party_members = COALESCE($2::jsonb, party_members),
                    updated_at = NOW()
              WHERE id = $3`,
            [input.attending ? 'attending' : 'declined',
             input.resolvedMembers ? JSON.stringify(input.resolvedMembers) : null,
             guest.id],
        );

        await client.query('COMMIT');
        return { id, isUpdate };
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
    } finally {
        client.release();
    }
}

/**
 * Who is coming and what each of them asked for, one line per person — the
 * plate first, then the restrictions. Empty for a decline, and for an answer
 * that said nothing about anybody.
 */
function personLines(input: RsvpInput, menu: RsvpMenu): string[] {
    if (!input.attending || !input.entries) return [];
    return input.entries
        .filter(e => (e.name ?? '').trim())
        .map(e => {
            const parts = answerParts(e, menu);
            if (parts.length === 0 && menuActive(menu)) parts.push('Hauptgang noch offen');
            return `${(e.name ?? '').trim()}: ${parts.length ? parts.join(', ') : 'keine Angaben'}`;
        });
}

/**
 * Tell the couple a reply came in. The guest gets no confirmation mail of their
 * own any more: the form stopped asking for an address, and the confirmation
 * on the page is the receipt.
 */
async function sendEmails(input: RsvpInput) {
    if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.NOTIFICATION_EMAIL) return;
    const config = getSiteConfig();
    const lines = personLines(input, menuOf(config));
    const port = parseInt(process.env.SMTP_PORT || '587', 10);
    try {
        const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port,
            // Implicit TLS on 465; STARTTLS is negotiated on 587/25.
            secure: port === 465,
            auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
        });

        await transporter.sendMail({
            from: `"Hochzeits-Bot" <${process.env.SMTP_USER}>`,
            to: process.env.NOTIFICATION_EMAIL,
            subject: `Neue Rückmeldung von ${input.guestName}`,
            text: `Name: ${input.guestName}\nZusage: ${input.attending ? 'Ja' : 'Nein'}\nPersonen: ${input.attending ? input.guestCount : 0}\nNachricht: ${input.message ?? ''}${lines.length ? `\n\nAngaben:\n${lines.map(l => `- ${l}`).join('\n')}` : ''}`,
        });
    } catch (emailError) {
        console.error('Failed to send email:', emailError);
    }
}

async function handle(request: Request) {
    let body: unknown;
    try {
        body = await request.json();
    } catch {
        return NextResponse.json({ error: 'Ungültiges JSON' }, { status: 400 });
    }
    const input = parseInput(body, menuOf(getSiteConfig()));
    if (typeof input === 'string') return NextResponse.json({ error: input }, { status: 400 });

    try {
        const { id, isUpdate } = await saveRsvp(input);
        await sendEmails(input);
        return NextResponse.json({ success: true, id, updated: isUpdate });
    } catch (error) {
        const status = (error as { status?: number }).status;
        if (status === 404) {
            return NextResponse.json(
                { error: 'Wir konnten diesen Namen nicht auf der Gästeliste finden. Bitte geht zurück und prüft die Schreibweise.' },
                { status: 404 },
            );
        }
        if (status === 400) {
            return NextResponse.json({ error: (error as Error).message }, { status: 400 });
        }
        console.error('RSVP API Error:', error);
        return NextResponse.json({ error: 'Interner Serverfehler' }, { status: 500 });
    }
}

export async function POST(request: Request) {
    return handle(request);
}

/** Same as POST: the household is found by name, so an update needs no id. */
export async function PUT(request: Request) {
    return handle(request);
}
