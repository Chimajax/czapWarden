// NOTE (Windows): vite-node intermittently registers one source file under both
// "c:/..." and "C:/..." module ids, instantiating its classes twice, so
// `instanceof` across modules can fail under vitest only. Safety-relevant error
// types therefore use brand checks (isKilled, isPostRejected). See tests/e2e for
// the same behaviour verified in a real Node process.
export default { test: { fileParallelism: false, include: ["tests/unit/**/*.test.ts", "tests/e2e/**/*.test.ts"] } };
