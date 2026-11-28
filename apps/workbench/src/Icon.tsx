import type { JSX } from 'preact';

// Injected from the checked-in sprite by scripts/build.ts.
declare const INLINE_ICONS: Record<string, { viewBox: string; content: string }>;

function definition(name: string) {
  return Object.hasOwn(INLINE_ICONS, name) ? INLINE_ICONS[name] : undefined;
}

export function Icon({ name, ...props }: JSX.IntrinsicElements['svg'] & { name: string }) {
  const entry = definition(name);
  return <svg {...props} viewBox={entry?.viewBox ?? '0 0 24 24'} aria-hidden="true"
    data-icon-name={name} dangerouslySetInnerHTML={{ __html: entry?.content ?? '' }} />;
}

export function createIcon(name: string) {
  const entry = definition(name);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', entry?.viewBox ?? '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.dataset.iconName = name;
  if (entry) svg.innerHTML = entry.content;
  return svg;
}
