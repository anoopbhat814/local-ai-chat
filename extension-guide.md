# Layer 3.B: Chrome Extension Content Script Injection Guide

If you prefer to bypass CDP scripts or want an inline browser assistant that communicates directly with the local server, you can load a simple local Chrome Extension that injects a lightweight content script (`content.js`) natively into AI web portals (DeepSeek, Kimi, etc.).

---

## Extension File Structure

Create a folder named `apex-chrome-extension` anywhere on your machine containing these two files:

### 1. `manifest.json`
```json
{
  "manifest_version": 3,
  "name": "Apex Responder Bridge",
  "version": "1.0",
  "description": "Injects prompts and intercepts completion streams on AI frontends",
  "permissions": [
    "activeTab"
  ],
  "content_scripts": [
    {
      "matches": [
        "*://*.deepseek.com/*",
        "*://*.kimi.moonshot.cn/*"
      ],
      "js": ["content.js"],
      "run_at": "document_end"
    }
  ]
}
```

### 2. `content.js`
```javascript
// Polls the local server for incoming prompts, fills textarea and submits
setInterval(async () => {
  try {
    const res = await fetch('http://localhost:5000/v1/extension/next-prompt');
    const data = await res.json();
    
    if (data && data.prompt) {
      console.log('[Apex Extension] Received prompt:', data.prompt);
      
      const textarea = document.querySelector('textarea');
      if (textarea) {
        textarea.focus();
        textarea.value = data.prompt;
        
        // Trigger React/Vue input listeners
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        
        // Locate and click submit button
        const submitBtn = document.querySelector('button[type="submit"], div[role="button"][aria-label="Send"]');
        if (submitBtn) {
          submitBtn.click();
        } else {
          // Fallback to Enter keypress
          const enterEvent = new KeyboardEvent('keydown', {
            key: 'Enter',
            code: 'Enter',
            keyCode: 13,
            which: 13,
            bubbles: true
          });
          textarea.dispatchEvent(enterEvent);
        }
      }
    }
  } catch (err) {
    // Silent fail if local server is not running
  }
}, 3000); // Check for prompts every 3 seconds
```

---

## Installation Steps

1. Open **Google Chrome** retail browser.
2. Navigate to `chrome://extensions/`.
3. Enable **Developer mode** (toggle in the top-right corner).
4. Click **Load unpacked** in the top-left corner.
5. Select the folder containing `manifest.json` and `content.js`.
6. The extension is now active and will inject `content.js` whenever you navigate to `chat.deepseek.com`.
