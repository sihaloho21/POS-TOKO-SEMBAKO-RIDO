import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { ErrorBoundary } from './app/components/ErrorBoundary.tsx';
import './index.css';
import { registerSW } from 'virtual:pwa-register';
import { useToastStore } from './core/toast-store';
import { db } from './core/database';

// Prevent unhandled promise rejections and errors from crashing the app silently
window.addEventListener('unhandledrejection', (event) => {
  if (event.reason?.message?.includes('WebSocket') || event.reason?.message?.includes('HMR')) {
    event.preventDefault();
    return;
  }
  console.warn('Unhandled promise rejection captured:', event.reason);
  event.preventDefault();
});

window.addEventListener('error', (event) => {
  const msg = event.error?.message || event.message || '';
  if (msg.includes('WebSocket') || msg.includes('HMR')) {
    event.preventDefault();
    return;
  }
  console.warn('Global error captured:', event.error || event.message);
});

// Register service worker in production only
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  const updateSW = registerSW({
    async onNeedRefresh() {
      try {
        const pendingCount = await db.syncQueue
          .where('status')
          .anyOf(['PENDING', 'SYNCING'])
          .count();
        if (pendingCount > 0) {
          useToastStore.getState().addToast(
            `Pembaruan aplikasi siap, namun masih ada ${pendingCount} antrian sinkronisasi. Selesaikan transaksi/sync terlebih dahulu.`,
            'warning',
            8000
          );
          return;
        }
      } catch {
        // fallback notify
      }
      useToastStore.getState().addToast(
        'Versi baru aplikasi tersedia. Tutup/selesaikan nota aktif lalu muat ulang halaman.',
        'info',
        7000
      );
      setTimeout(() => {
        updateSW(true);
      }, 6500);
    },
    onOfflineReady() {
      console.log('App ready to work offline');
    },
  });
}

const rootElement = document.getElementById('root');
if (rootElement) {
  createRoot(rootElement, {
    onUncaughtError(error, errorInfo) {
      console.error('React Root onUncaughtError:', error, errorInfo?.componentStack);
    },
    onCaughtError(error, errorInfo) {
      console.error('React Root onCaughtError:', error, errorInfo?.componentStack);
    },
    onRecoverableError(error, errorInfo) {
      console.warn('React Root onRecoverableError:', error, errorInfo?.componentStack);
    }
  }).render(
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  );
}
