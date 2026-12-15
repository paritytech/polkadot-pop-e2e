const noop = () => {};
const scope = { setTag: noop, setExtra: noop, setContext: noop, setLevel: noop, setFingerprint: noop };
export const init = noop, captureException = noop, captureMessage = noop, addBreadcrumb = noop, setTag = noop, setUser = noop, setContext = noop;
export const withScope = (run) => run(scope), startSpan = (_options, run) => run({ end: noop }), metrics = { distribution: noop, count: noop, gauge: noop, increment: noop };
export default { init, captureException, captureMessage, addBreadcrumb, setTag, setUser, setContext, withScope, startSpan, metrics };
