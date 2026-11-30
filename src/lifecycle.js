// process state the health checks read. server.js sets draining when the
// platform asks us to stop (SIGTERM), so readiness starts answering 503

let draining = false;

export const isDraining = () => draining;

export function startDraining() {
  draining = true;
}

// only for tests, a real process never comes back from draining
export function stopDraining() {
  draining = false;
}
