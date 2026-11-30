// The list of projects and their links that a dev server gives the app (`GET /feed`, bearer token), so the app's
// own list follows what is published: a project's main address and its previews, each with a label.
//
//   { "version": 1, "source": "my-server",
//     "projects": [ { "id": "my-game", "name": "My game",
//                     "links": [ { "id": "main", "label": "main", "url": "https://my-game.example/",
//                                  "updated": "2026-11-14T10:00:00Z", "detail": "1a2b3c4" } ] } ] }
//
// `id`s must stay the same from one answer to the next: the app knows a link by `<project id>/<link id>`.
// `updated` (when what the link shows last changed) and `detail` (a commit, a note) are optional.
// `source` names who gives the feed, the same every time (not its address, which can change): the app only ever
// removes links that the same source brought, so a phone can follow one server and then another without one
// emptying what the other listed.
const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

const address = (value) => {
  try {
    const url = new URL(text(value, 2000));
    return ['http:', 'https:'].includes(url.protocol) && url.hostname ? url.href : '';
  } catch {
    return '';
  }
};

const moment = (value) => {
  const time = Date.parse(text(value, 40));
  return Number.isFinite(time) ? new Date(time).toISOString().replace(/\.\d+Z$/, 'Z') : '';
};

/// What the app is sent: only well-formed projects and links, ids unique, text cut to size. Anything else is dropped,
/// so one bad entry never costs the app the rest of the list.
export function cleanFeed(raw) {
  const projects = [];
  const seenProjects = new Set();
  for (const project of Array.isArray(raw?.projects) ? raw.projects : []) {
    const id = text(project?.id, 80);
    const name = text(project?.name, 80) || id;
    if (!id || seenProjects.has(id)) continue;
    const links = [];
    const seenLinks = new Set();
    for (const link of Array.isArray(project.links) ? project.links : []) {
      const linkId = text(link?.id, 80);
      const url = address(link?.url);
      if (!linkId || !url || seenLinks.has(linkId)) continue;
      seenLinks.add(linkId);
      const updated = moment(link.updated);
      const detail = text(link.detail, 80);
      links.push({ id: linkId, label: text(link.label, 80) || linkId, url, ...(updated ? { updated } : {}), ...(detail ? { detail } : {}) });
    }
    if (!links.length) continue;
    seenProjects.add(id);
    projects.push({ id, name, links });
  }
  const source = text(raw?.source, 80);
  return { version: 1, ...(source ? { source } : {}), projects };
}
