export async function runWithConcurrency(items, concurrency, worker) {
  if (!items.length) return [];
  const queue = items.slice();
  const results = [];
  const workers = [];
  const limit = Math.max(1, Math.floor(Number(concurrency)) || 1);
  const workerCount = Math.min(limit, queue.length);
  for (let i = 0; i < workerCount; i++) {
    workers.push((async () => {
      while (queue.length) {
        const item = queue.shift();
        try {
          results.push(await worker(item));
        } catch (err) {
          results.push({ status: 'error', error: err });
        }
      }
    })());
  }
  await Promise.all(workers);
  return results;
}
