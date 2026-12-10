import { create } from 'zustand';
import type { User } from './types';
import { CloudAuthService } from './services/cloud-auth-service';

interface AuthState {
  currentUser: User | null;
  isAuthenticated: boolean;
  logout: () => Promise<void>;
  initializeAuth: () => Promise<void>;
}

export const useAuthStore = create<AuthState>(() => ({
  currentUser: null,
  isAuthenticated: false,

  initializeAuth: async () => {
    try {
      await CloudAuthService.ensureAuthenticated();
    } catch (error) {
      console.warn('Cloud Auth initialize warning:', error);
    }
  },

  logout: async () => {
    try {
      await CloudAuthService.logout();
    } catch (error) {
      console.warn('Google logout warning:', error);
    }
  },
}));
