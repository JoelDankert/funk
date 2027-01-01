// Runs before the page's own script. It only watches the page and presses its buttons,
// so the server needs no changes for the app.
(() => {
  if (window.top !== window) return;
  const tell = message => window.funkNative.postMessage(JSON.stringify(message));

  // Chat messages of others, for a notification while the app is not in front.
  window.EventSource = class extends window.EventSource {
    constructor(url, options) {
      super(url, options);
      const id = new URL(url, location.href).searchParams.get('id');
      let own;
      this.addEventListener('people', event => { own = JSON.parse(event.data).find(person => person.id === id)?.ip ?? own; });
      this.addEventListener('chat', event => {
        const {ip, name, text} = JSON.parse(event.data);
        if (own && ip !== own) tell({type: 'chat', name, text});
      });
    }
  };

  addEventListener('DOMContentLoaded', () => {
    const $ = id => document.getElementById(id);
    const call = $('call'), mute = $('mute'), stage = $('stage');
    if (!call || !mute || !stage) return;

    const report = () => tell({type: 'state', call: call.classList.contains('in'),
      muted: mute.getAttribute('aria-pressed') === 'true', stream: !stage.hidden});
    const watch = new MutationObserver(report);
    watch.observe(call, {attributeFilter: ['class']});
    watch.observe(mute, {attributeFilter: ['aria-pressed']});
    watch.observe(stage, {attributeFilter: ['hidden']});

    // A long press opens the volume menu of a person; it must not select text.
    for (const part of [$('people'), stage]) if (part) part.style.userSelect = 'none';

    // Servers with an older page close a covering chat as soon as its button is touched, and the
    // click that follows opens it again. Keeping the touch from the page lets the button close it.
    $('talk')?.addEventListener('pointerdown', event => event.stopPropagation());

    const server = document.createElement('button');
    server.textContent = 'Server ändern';
    Object.assign(server.style, {gridColumn: '1 / -1', height: '36px', borderRadius: '12px'});
    server.addEventListener('click', () => tell({type: 'server'}));
    $('topics')?.append(server);
  });
})();
