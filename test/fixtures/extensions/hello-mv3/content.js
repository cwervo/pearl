chrome.runtime.sendMessage('count').then(n => { document.documentElement.dataset.helloMv3 = String(n); });
