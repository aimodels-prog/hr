/** Bound a UI wait without treating a failed request as an empty result. */
export async function withRequestTimeout<T>(
  request: Promise<T>,
  message: string,
  milliseconds = 20_000,
  cancelRequest?: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(message));
          cancelRequest?.();
        }, milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function withAbortableRequestTimeout<T>(
  request: (signal: AbortSignal) => Promise<T>,
  parentSignal: AbortSignal,
  message: string,
): Promise<T> {
  const controller = new AbortController();
  const signal = AbortSignal.any([parentSignal, controller.signal]);
  return withRequestTimeout(request(signal), message, 20_000, () => controller.abort());
}
