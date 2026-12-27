/**
 * The digest a pushed image is reported by, or null. `pushed` is what `docker push` printed,
 * which ends with the digest it pushed; `held` is what the registry answers for the tag, as
 * JSON. Only where both say the same is it that of the image that was built. What this
 * computer notes of an image has no part in it: the image stores of Docker note it each in
 * its own way.
 */
export function digestOf(pushed: string, held: string): string | null {
  const named = [...pushed.matchAll(/^\S+: digest: (sha256:[0-9a-f]{64}) size: \d+$/gm)];
  if (named.length !== 1) return null;
  try {
    const answer = JSON.parse(held) as { digest?: unknown } | null;
    const digest = named[0]?.[1] ?? null;
    return answer?.digest === digest ? digest : null;
  } catch {
    return null;
  }
}

/**
 * Whether what the registry holds, by its digest and its manifest, is the image that was built
 * here. The identifier of a built image is the digest of its manifest in the image store of
 * containerd, and of its configuration in the older one.
 */
export function isThisBuild(id: string, digest: string, manifest: string): boolean {
  const { config } = JSON.parse(manifest) as { config?: { digest?: unknown } };
  return id === digest || id === config?.digest;
}
