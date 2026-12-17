import { redirect } from 'next/navigation';

// There is no "Über uns" page or section any more. The route stays so that old
// links and bookmarks still land somewhere: on the start page.
export default function AboutPage() {
    redirect('/');
}
