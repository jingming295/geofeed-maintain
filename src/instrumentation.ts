/**
 * Next.js 进程启动钩子（Node runtime）。
 * 只读取一次配置：`SESSION_SECRET` 缺失或过短时启动即失败，而不是等到第一次请求。
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  const { getConfig } = await import("./server/config");
  getConfig();
}
