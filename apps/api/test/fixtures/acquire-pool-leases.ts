export async function acquirePoolLeases<T>(
  count: number,
  acquire: () => Promise<T>,
  leases: T[]
): Promise<void> {
  if (!Number.isInteger(count) || count < 1 || count > 16) {
    throw new RangeError('A bounded test lease count is required.');
  }

  // Do not return cleanup ownership while another acquisition can still succeed.
  const results = await Promise.allSettled(Array.from({ length: count }, async () => {
    const lease = await acquire();
    leases.push(lease);
  }));
  const failure = results.find(result => result.status === 'rejected');
  if (failure?.status === 'rejected') {
    throw failure.reason as unknown;
  }
}
