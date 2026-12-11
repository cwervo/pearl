chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg === 'count') chrome.storage.local.get({ n: 0 }).then(({ n }) => chrome.storage.local.set({ n: n + 1 }).then(() => reply(n + 1)));
  return true;
});
