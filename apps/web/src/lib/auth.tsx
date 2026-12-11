import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { api, setOnUnauthorized, setToken, ApiError } from "./api";
import { identifyUser, resetAnalytics } from "./analytics";

export interface Me {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
  emailVerified: boolean;
  phone: string | null;
  revolut: string | null;
  paypal: string | null;
  pinnedGroupIds: string[];
  autoConfirmPayments: boolean;
}

interface AuthContextValue {
  user: Me | null;
  loading: boolean;
  login: (email: string, password: string) => Promise<void>;
  register: (name: string, email: string, password: string) => Promise<void>;
  logout: () => void;
  googleLogin: () => void;
  exchangeGoogleCode: (code: string, redirectUri: string, state?: string | null) => Promise<void>;
  refreshUser: () => Promise<void>;
  updateUser: (patch: Partial<Me>) => void;
  showOnboarding: boolean;
  dismissOnboarding: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

const ONBOARDING_KEY = "divido.onboarding_done";

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  const [showOnboarding, setShowOnboarding] = useState(false);

  useEffect(() => {
    setOnUnauthorized(() => {
      setToken(null);
      setUser(null);
    });
  }, []);

  useEffect(() => {
    async function bootstrap() {
      if (!localStorage.getItem("divido.token")) {
        setLoading(false);
        return;
      }
      try {
        const { user } = await api.get<{ user: Me }>("/auth/me");
        setUser(user);
        identifyUser(user.id);
      } catch {
        setToken(null);
      } finally {
        setLoading(false);
      }
    }
    bootstrap();
  }, []);

  // Check onboarding status after auth
  useEffect(() => {
    if (user && !localStorage.getItem(ONBOARDING_KEY)) {
      setShowOnboarding(true);
    }
  }, [user]);

  const dismissOnboarding = () => {
    localStorage.setItem(ONBOARDING_KEY, "1");
    setShowOnboarding(false);
  };

  async function afterAuth(token: string, user: Me) {
    setToken(token);
    setUser(user);
    identifyUser(user.id);
  }

  async function login(email: string, password: string) {
    const res = await api.post<{ token: string; user: Me }>("/auth/login", { email, password });
    await afterAuth(res.token, res.user);
  }

  async function register(name: string, email: string, password: string) {
    const res = await api.post<{ token: string; user: Me }>("/auth/register", {
      name,
      email,
      password,
    });
    await afterAuth(res.token, res.user);
  }

  function logout() {
    setToken(null);
    setUser(null);
    resetAnalytics();
  }

  async function refreshUser() {
    const { user: fresh } = await api.get<{ user: Me }>("/auth/me");
    setUser(fresh);
  }

  function updateUser(patch: Partial<Me>) {
    setUser((prev) => (prev ? { ...prev, ...patch } : prev));
  }

  async function googleLogin() {
    const redirectUri = `${window.location.origin}/auth/google/callback`;
    const { url } = await api.get<{ url: string }>(
      `/auth/google/url?redirect_uri=${encodeURIComponent(redirectUri)}`
    );
    window.location.href = url;
  }

  async function exchangeGoogleCode(code: string, redirectUri: string, state?: string | null) {
    const res = await api.post<{ token: string; user: Me }>("/auth/google", {
      code,
      redirect_uri: redirectUri,
      state: state ?? undefined,
    });
    await afterAuth(res.token, res.user);
  }

  return (
    <AuthContext.Provider
      value={{ user, loading, login, register, logout, googleLogin, exchangeGoogleCode, refreshUser, updateUser, showOnboarding, dismissOnboarding }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth debe usarse dentro de AuthProvider");
  return ctx;
}

export { ApiError };
