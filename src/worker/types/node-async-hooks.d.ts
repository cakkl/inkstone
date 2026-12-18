// Worker 侧 tsconfig 的 `types` 只含 workers-types，node 内置模块需按需声明（参见 node-crypto.d.ts）。
declare module 'node:async_hooks' {
  export class AsyncLocalStorage<T> {
    getStore(): T | undefined
    run<R>(store: T, callback: () => R): R
  }
}
