/** Loads Razorpay Checkout on demand. Card and UPI details are typed into Razorpay's frame only. */
declare global {
  interface Window { Razorpay?: new (options: Record<string, unknown>) => { open: () => void } }
}

const SRC = 'https://checkout.razorpay.com/v1/checkout.js';

function load(): Promise<void> {
  if (window.Razorpay) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = SRC;
    script.onload = () => resolve();
    script.onerror = () => { script.remove(); reject(new Error('Could not load the payment window. Check your connection.')); };
    document.body.appendChild(script);
  });
}

/** Resolves with Razorpay's signed response, or null if the window is closed. */
export async function openCheckout(options: Record<string, unknown>): Promise<Record<string, string> | null> {
  await load();
  return new Promise((resolve) => {
    new window.Razorpay!({
      name: 'TeamBridge',
      ...options,
      handler: (response: Record<string, string>) => resolve(response),
      modal: { ondismiss: () => resolve(null) },
    }).open();
  });
}
