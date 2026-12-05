// PAN-6040 (WI-9, CP-3): a React 19 development build with a named component, so the
// page-world script can be checked against real fibers in real Chromium.
import { createRoot } from 'react-dom/client';

function CheckoutButton() {
  return <button id="checkout">Checkout</button>;
}

function Cart() {
  return (
    <main>
      <p>Total $12</p>
      <CheckoutButton />
    </main>
  );
}

createRoot(document.getElementById('root') as HTMLElement).render(<Cart />);
