export async function prepareOfflineApp(): Promise<void> {
  if (!import.meta.env.PROD) return;
  if (!('serviceWorker' in navigator)) throw new Error('Offline downloads need HTTPS or localhost in a supported browser.');
  await new Promise<void>((resolve, reject) => {
    const channel = new MessageChannel();
    const timer = window.setTimeout(() => finish(new Error('The offline reader is still preparing. Stay connected and try again.')), 15_000);
    function finish(error?: Error) {
      clearTimeout(timer);
      channel.port1.close();
      if (error) reject(error);
      else resolve();
    }
    channel.port1.onmessage = event => {
      if (event.data?.ready === true) finish();
    };
    void navigator.serviceWorker.ready.then(registration => {
      registration.active?.postMessage({ type: 'AFTERFRAME_OFFLINE_READY' }, [channel.port2]);
    }).catch(() => finish(new Error('Could not prepare the offline reader. Reconnect and try again.')));
  });
}
