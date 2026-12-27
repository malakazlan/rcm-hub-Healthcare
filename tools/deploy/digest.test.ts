import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digestOf, isThisBuild } from './digest.ts';

/**
 * What Docker printed for one small image, word for word, by its two image stores: that of
 * containerd (29.10.2) and the older one (28.0.4). `held` is the registry's answer for the
 * tag, and `changed` its answer after another manifest was put under it.
 */
const stores = {
  containerd: {
    digest: 'sha256:40e3a96f3e2c093dbdcf2d820d369d6bb9c9f2bdeadda6ce39c78989aeb8f41e',
    pushed: `The push refers to repository [127.0.0.1:5066/own/x/database]
b213adcfc934: Pushed
abc: digest: sha256:40e3a96f3e2c093dbdcf2d820d369d6bb9c9f2bdeadda6ce39c78989aeb8f41e size: 475
`,
    held: `{
  "mediaType": "application/vnd.oci.image.manifest.v1+json",
  "digest": "sha256:40e3a96f3e2c093dbdcf2d820d369d6bb9c9f2bdeadda6ce39c78989aeb8f41e",
  "size": 475
}`,
    changed: `{
  "schemaVersion": 2,
  "mediaType": "application/vnd.oci.image.index.v1+json",
  "digest": "sha256:ac6b38c4ef5ec933b047e214d55d02372b770680b9ed745ee8dbeddccc6608d0",
  "size": 374,
  "manifests": [
    {
      "mediaType": "application/vnd.oci.image.manifest.v1+json",
      "digest": "sha256:40e3a96f3e2c093dbdcf2d820d369d6bb9c9f2bdeadda6ce39c78989aeb8f41e",
      "size": 475,
      "platform": {
        "architecture": "amd64",
        "os": "linux"
      }
    }
  ]
}`,
  },
  older: {
    digest: 'sha256:82eab349461f8439edee7315bdf67bc2dc66946bf5d533678af91445e17b144f',
    pushed: `The push refers to repository [127.0.0.1:5000/own/x/database]
da758f68dbe4: Preparing
da758f68dbe4: Layer already exists
abc: digest: sha256:82eab349461f8439edee7315bdf67bc2dc66946bf5d533678af91445e17b144f size: 523
`,
    held: `{
  "mediaType": "application/vnd.docker.distribution.manifest.v2+json",
  "digest": "sha256:82eab349461f8439edee7315bdf67bc2dc66946bf5d533678af91445e17b144f",
  "size": 523
}`,
    changed: `{
  "schemaVersion": 2,
  "mediaType": "application/vnd.docker.distribution.manifest.list.v2+json",
  "digest": "sha256:63a5a4164fc7373161702b5091411bd5c4e2a4bc91273749c165d041a7b919cf",
  "size": 402,
  "manifests": [
    {
      "mediaType": "application/vnd.docker.distribution.manifest.v2+json",
      "digest": "sha256:82eab349461f8439edee7315bdf67bc2dc66946bf5d533678af91445e17b144f",
      "size": 523,
      "platform": {
        "architecture": "amd64",
        "os": "linux"
      }
    }
  ]
}`,
  },
};

test('publish: a digest is taken when the push and the registry say the same one, from either store of Docker [LD-15/121]', () => {
  for (const [store, { digest, pushed, held, changed }] of Object.entries(stores)) {
    assert.equal(digestOf(pushed, held), digest, store);
    // The image that was pushed stands in the list that took its place, and is not it.
    assert.equal(digestOf(pushed, changed), null, store);
    // A push that names no digest, or more than one, is not that of one image.
    assert.equal(digestOf('', held), null, store);
    assert.equal(digestOf(pushed.replace(/^abc: .*$/m, 'abc: pushed'), held), null, store);
    const second = pushed.replace(/^abc: .*$/m, (line) => `${line}\n${line.replace('abc', 'def')}`);
    assert.equal(digestOf(second, held), null, store);
    // Nor is an answer without one.
    assert.equal(digestOf(pushed, '{}'), null, store);
    assert.equal(digestOf(pushed, digest), null, store);
    assert.equal(digestOf(pushed, ''), null, store);
    assert.equal(digestOf(pushed, 'null'), null, store);
  }
  assert.equal(digestOf(stores.older.pushed, stores.containerd.held), null);
});

test('publish: what the registry holds is this build, by the identifier of either store of Docker [LD-15/121]', () => {
  const digest = `sha256:${'a'.repeat(64)}`;
  const config = `sha256:${'b'.repeat(64)}`;
  const manifest = JSON.stringify({ schemaVersion: 2, config: { digest: config } });
  assert.ok(isThisBuild(digest, digest, manifest), 'containerd');
  assert.ok(isThisBuild(config, digest, manifest), 'older');
  assert.ok(!isThisBuild(`sha256:${'c'.repeat(64)}`, digest, manifest));
  // A list of images has no configuration, and no build of ours is one.
  assert.ok(!isThisBuild(config, digest, JSON.stringify({ manifests: [{ digest: config }] })));
});
