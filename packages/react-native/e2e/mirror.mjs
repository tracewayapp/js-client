// rrweb's replayer, strictly: every event must apply to the page the events before it built. A node added while
// it is on the page, a remove of a node not under that parent, an add under a missing parent or before a missing
// sibling, and a text or attribute change of a missing node are errors. The same model the Android and iOS SDKs'
// wireframe checks use.

export class Mirror {
  constructor() {
    this.nodes = new Map();
    this.root = null;
    this.errors = [];
  }

  build(n, parent, withChildren) {
    if (this.nodes.has(n.id)) this.errors.push(`id ${n.id} added while on the page`);
    const node = {
      id: n.id,
      type: n.type,
      tag: n.type === 2 ? n.tagName : null,
      text: n.type === 3 ? n.textContent : null,
      attrs: { ...(n.attributes || {}) },
      children: [],
      parent,
    };
    this.nodes.set(n.id, node);
    if (withChildren) for (const child of n.childNodes || []) node.children.push(this.build(child, node, true));
    return node;
  }

  unmap(node) {
    this.nodes.delete(node.id);
    for (const child of node.children) this.unmap(child);
  }

  full(node) {
    this.nodes = new Map();
    this.root = this.build(node, null, true);
  }

  mutation(d, at) {
    for (const key of ["removes", "adds", "texts", "attributes"]) {
      if (!Array.isArray(d[key])) {
        this.errors.push(`${at}: ${key} is not a list`);
        return;
      }
    }
    for (const r of d.removes) {
      const node = this.nodes.get(r.id);
      const parent = this.nodes.get(r.parentId);
      if (!node || !parent || !parent.children.includes(node)) {
        this.errors.push(`${at}: bad remove ${JSON.stringify(r)}`);
        continue;
      }
      parent.children.splice(parent.children.indexOf(node), 1);
      this.unmap(node);
    }
    for (const a of d.adds) {
      const parent = this.nodes.get(a.parentId);
      if (!parent) {
        this.errors.push(`${at}: add under missing ${a.parentId}`);
        continue;
      }
      const node = this.build(a.node, parent, false);
      const next = a.nextId;
      if (next === null || next === undefined) parent.children.push(node);
      else if (this.nodes.has(next) && parent.children.includes(this.nodes.get(next)))
        parent.children.splice(parent.children.indexOf(this.nodes.get(next)), 0, node);
      else {
        this.errors.push(`${at}: add before missing ${next}`);
        parent.children.push(node);
      }
    }
    for (const t of d.texts) {
      const node = this.nodes.get(t.id);
      if (!node || node.tag !== null) {
        this.errors.push(`${at}: bad text ${t.id}`);
        continue;
      }
      node.text = t.value;
    }
    for (const a of d.attributes) {
      const node = this.nodes.get(a.id);
      if (!node) {
        this.errors.push(`${at}: attributes of missing ${a.id}`);
        continue;
      }
      for (const [k, v] of Object.entries(a.attributes || {})) {
        if (v === null) delete node.attrs[k];
        else node.attrs[k] = v;
      }
    }
  }

  /** The texts under the wireframe's screen node (the element with id="tw"), else under the root. */
  texts() {
    const out = [];
    const walk = (n) => {
      if (n.text !== null && n.text !== undefined && n.parent?.tag !== "style") out.push(n.text);
      for (const child of n.children) walk(child);
    };
    const screen = [...this.nodes.values()].find((n) => n.attrs.id === "tw") || this.root;
    if (screen) walk(screen);
    return out;
  }

  /** Elements of the screen whose class list holds `name`. */
  withClass(name) {
    return [...this.nodes.values()].filter((n) =>
      String(n.attrs.class ?? "").split(/\s+/).includes(name),
    );
  }

  apply(event, index) {
    if (event.type === 2) this.full(event.data.node);
    else if (event.type === 3 && event.data.source === 0) this.mutation(event.data, `event ${index}`);
    else if (event.type === 3 && event.data.source === 2 && !this.nodes.has(event.data.id))
      this.errors.push(`event ${index}: touch on a node not on the page`);
  }
}

/**
 * Plays `events` from start to end. `seen` is every text that was on the screen at some point, `frames` the texts
 * after each full snapshot or mutation (for "what did the replay show when").
 */
export function play(events) {
  const mirror = new Mirror();
  const seen = new Set();
  const frames = [];
  events.forEach((event, index) => {
    mirror.apply(event, index);
    if (event.type === 2 || (event.type === 3 && event.data?.source === 0)) {
      const texts = mirror.texts();
      for (const text of texts) seen.add(text);
      frames.push({ timestamp: event.timestamp, texts });
    }
  });
  return { mirror, seen, frames };
}
