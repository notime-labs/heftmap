import { buildIndexState } from '../src/core/index.js';
import { CancelledError, type IndexRunner } from '../src/extension/runner.js';

/** El núcleo en el mismo hilo, para probar la extensión sin el bundle del worker. */
export const inProcessRunner: IndexRunner = (root, opts, events) => {
  let cancelled = false;
  let state: Awaited<ReturnType<typeof buildIndexState>> | undefined;
  const run = async () => {
    state = await buildIndexState(root, opts, {
      onProgress: (p) => !cancelled && events.onProgress(p),
      onPartial: (i) => !cancelled && events.onPartial(i),
    });
    if (cancelled) throw new CancelledError();
    return state.index;
  };
  const result = run();
  return {
    result,
    apply: async (changes) => {
      await result;
      if (cancelled || !state) throw new CancelledError();
      return state.apply(changes);
    },
    cancel: () => void (cancelled = true),
  };
};
