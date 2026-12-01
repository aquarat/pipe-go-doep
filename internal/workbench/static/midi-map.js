// MIDI CC mapping controller: MIDI learn, and incoming CCs moving mapped rack
// controls. The coordinator supplies the project and the same preview/commit
// path a dial drag uses. No DOM, so it runs under node --test.
import { matchMappings, parameterSpec, ccToValue, defaultMappingRange } from './rack-model.js';
export { learnMapping } from './rack-model.js';

/**
 * getProject() returns the editable project or null. onLearn(mapping, target)
 * saves a new mapping. onPreview(changes) receives every control change since
 * the last commit, at most once per `frameMs`, like a dial drag's
 * onPreviewParameter. onCommit(changes) runs once the CCs have been idle for
 * `idleMs`, like a dial release. A change is {nodeIndex, name, value}.
 */
export function createMidiMapper({ getProject, onLearn, onPreview, onCommit, frameMs = 16, idleMs = 300, timers = globalThis }) {
  let target = null, pending = new Map(), pendingID = null, frame = null, idle = null;
  // Pending moves belong to one project: drop them if another one is open.
  const current = () => pending.size && getProject()?.id === pendingID;
  const flush = () => { frame = null; if (current()) onPreview([...pending.values()]); };
  const commit = () => {
    idle = null;
    if (frame) { timers.clearTimeout(frame); flush(); }
    const changes = current() ? [...pending.values()] : [];
    pending = new Map();
    if (changes.length) onCommit(changes);
  };
  return {
    /**
     * Arm MIDI learn for {node, name} (node id; or nodeIndex in the current
     * project), or disarm with null. The target is keyed by project and node
     * id, so index shifts never redirect it to another node.
     */
    arm(next) {
      const project = getProject(), nodes = Array.isArray(project?.nodes) ? project.nodes : [];
      const node = typeof next?.node === 'string' ? next.node : nodes[next?.nodeIndex]?.id;
      target = next && project && typeof node === 'string' && nodes.some(n => n?.id === node) ? { projectID: project.id, node, name: next.name } : null;
    },
    get armed() { return target; },
    /** Disarm if the armed node is gone or another project is open; true when it disarmed. */
    validate() {
      if (!target) return false;
      const project = getProject();
      if (project && project.id === target.projectID && project.nodes?.some?.(n => n?.id === target.node)) return false;
      target = null;
      return true;
    },
    /** Handle one parsed MIDI event; returns true if it was used. */
    handle(event) {
      if (event?.type !== 'cc') return false;
      const project = getProject();
      if (!project) return false;
      const nodes = Array.isArray(project.nodes) ? project.nodes : [];
      if (target) {
        const armed = target; target = null;
        const node = project.id === armed.projectID ? nodes.find(n => n?.id === armed.node) : null;
        if (!node) return false; // The armed control no longer exists: learn is cancelled.
        const value = node.params?.[armed.name] ?? parameterSpec(node.type, armed.name, project.sample_rate)?.default ?? 0;
        onLearn({ cc: event.cc, node: node.id, param: armed.name, ...defaultMappingRange(node.type, armed.name, value, project.sample_rate) }, armed);
        return true;
      }
      if (project.id !== pendingID) { pending = new Map(); pendingID = project.id; }
      let used = false;
      for (const mapping of matchMappings(project, event)) {
        const nodeIndex = nodes.findIndex(n => n?.id === mapping.node);
        const spec = nodeIndex < 0 ? null : parameterSpec(nodes[nodeIndex].type, mapping.param, project.sample_rate);
        if (!spec) continue; // Dangling mappings are ignored.
        pending.set(`${nodeIndex}/${mapping.param}`, { nodeIndex, name: mapping.param, value: ccToValue(mapping, event.value, spec) });
        used = true;
      }
      if (!used) return false;
      frame ??= timers.setTimeout(flush, frameMs);
      if (idle) timers.clearTimeout(idle);
      idle = timers.setTimeout(commit, idleMs);
      return true;
    },
    /** Commit anything pending now (e.g. before a project switch). */
    flush() { if (idle) { timers.clearTimeout(idle); commit(); } },
    /** Drop pending moves without committing. */
    cancel() { for (const t of [frame, idle]) if (t) timers.clearTimeout(t); frame = idle = null; pending = new Map(); target = null; },
  };
}
