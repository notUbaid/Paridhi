import { useEffect, useMemo, useState } from 'react';
import { readSiteContent, type SiteContent } from '@shared/site';
import { PREVIEW } from '../admin/preview';
import { LandingPage } from '../landing/Landing';
import { NotFound } from './NotFound';

const framed = window.parent !== window;

/**
 * The website with unsaved changes, shown inside the admin panel. It holds nothing private: the panel
 * sends it the draft. Links and the form do nothing here; clicking a part opens it in the editor.
 */
export default function PreviewPage() {
  const [draft, setDraft] = useState<SiteContent | null>(null);

  useEffect(() => {
    if (!framed) return;
    const tell = (message: object) => window.parent.postMessage(message, window.location.origin);
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.source !== window.parent || event.data?.type !== PREVIEW.show) return;
      setDraft(readSiteContent(event.data.site).site);
      const part = event.data.part as string | undefined;
      if (part) requestAnimationFrame(() => document.querySelector(`[data-part="${CSS.escape(part)}"]`)?.scrollIntoView({ block: 'start' }));
    };
    const onClick = (event: MouseEvent) => {
      const target = event.target as Element;
      if (target.closest('a')) event.preventDefault();
      const part = target.closest<HTMLElement>('[data-part]')?.dataset.part;
      if (part) tell({ type: PREVIEW.picked, part });
    };
    window.addEventListener('message', onMessage);
    document.addEventListener('click', onClick, true);
    tell({ type: PREVIEW.ready });
    return () => {
      window.removeEventListener('message', onMessage);
      document.removeEventListener('click', onClick, true);
    };
  }, []);

  const contact = useMemo(
    () => ({ whatsapp: draft?.contact.whatsapp.replace(/\D/g, '') || null, email: draft?.contact.email || null }),
    [draft]
  );

  if (!framed) return <NotFound />;
  if (!draft) return <div className="min-h-screen bg-mustard" />;
  return <LandingPage site={draft} contact={contact} onRequest={() => Promise.resolve()} />;
}
