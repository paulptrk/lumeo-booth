// splits a long list into pages, with Previous / Next buttons in `node`.
// render(items) draws the items on the current page. set(list) is called again on
// every refresh, and the page number is kept (and pulled back if the list got
// shorter), so a live refresh doesn't jump back to page 1

import { el } from "./dom.js";

export function createPager(node, { size = 10, render }) {
  let items = [];
  let page = 0;
  const label = el("span", { class: "muted" });
  const prev = el("button", { onclick: () => go(page - 1) }, "Previous");
  const next = el("button", { onclick: () => go(page + 1) }, "Next");
  node.replaceChildren(prev, label, next);

  const pageCount = () => Math.max(1, Math.ceil(items.length / size));

  function go(target) {
    page = Math.min(Math.max(0, target), pageCount() - 1);
    render(items.slice(page * size, (page + 1) * size));
    label.textContent = `Page ${page + 1} of ${pageCount()} · ${items.length} total`;
    prev.disabled = page === 0;
    next.disabled = page >= pageCount() - 1;
    // one page or less: no buttons needed
    node.hidden = items.length <= size;
  }

  return {
    set(list) {
      items = list;
      go(page);
    },
    // back to page 1 on the next set (after signing in as someone else)
    reset() {
      page = 0;
    },
  };
}
