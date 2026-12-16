import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';

declare global {
  interface Window {
    __FIZAIN_BOOTED__?: boolean;
  }
}

const rootEl = document.getElementById('root');
if (rootEl) {
  try {
    createRoot(rootEl).render(<App />);
    window.__FIZAIN_BOOTED__ = true;
    try {
      window.sessionStorage.removeItem('fizain_boot_retry');
    } catch {
      // Ignore storage restrictions
    }
  } catch (err) {
    console.error('Failed to mount Fizain Scan:', err);
    const wrap = document.createElement('div');
    wrap.className = 'min-h-screen flex flex-col items-center justify-center gap-3 p-6 text-center';
    const msg = document.createElement('p');
    msg.className = 'text-sm text-slate-600';
    msg.textContent = 'Something prevented Fizain Scan from starting. Please reload.';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'px-4 py-2 text-sm font-medium rounded-lg bg-slate-900 text-white cursor-pointer';
    btn.textContent = 'Reload App';
    btn.addEventListener('click', () => window.location.reload());
    wrap.appendChild(msg);
    wrap.appendChild(btn);
    rootEl.replaceChildren(wrap);
  }
}
