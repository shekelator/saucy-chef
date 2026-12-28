/** App shell: "not configured" banner, sign-out header, router. Web-only. */

import { useAuthenticator } from '@aws-amplify/ui-react';
import { Routes, Route, Link } from 'react-router-dom';
import HomeScreen from './HomeScreen';
import RecipeDetailScreen from './RecipeDetailScreen';
import ChatScreen from './ChatScreen';
import VoiceScreen from './VoiceScreen';
import { isConfigured } from '../config';

function Header() {
  const { user, signOut } = useAuthenticator((context) => [context.user, context.signOut]);
  const email = typeof user?.signInDetails?.loginId === 'string' ? user.signInDetails.loginId : undefined;
  return (
    <header className="app-header">
      <Link to="/" className="app-title">
        saucy-chef
      </Link>
      <div className="app-header-right">
        {email && <span className="app-user">{email}</span>}
        <Link to="/chat" className="button subtle">
          Chat
        </Link>
        <Link to="/voice" className="button subtle">
          Voice
        </Link>
        {signOut && (
          <button type="button" className="button subtle" onClick={() => void signOut()}>
            Sign out
          </button>
        )}
      </div>
    </header>
  );
}

export default function App() {
  return (
    <div className="app">
      {!isConfigured && (
        <div className="banner banner-error" role="alert">
          <strong>App not configured.</strong> Runtime config is still placeholder values
          (<code>src/config.ts</code>). Set <code>VITE_API_URL</code>, <code>VITE_USER_POOL_ID</code> and{' '}
          <code>VITE_USER_POOL_WEB_CLIENT_ID</code> (or deploy <code>infra/</code> and rerun) so the app can
          reach the API.
        </div>
      )}
      {isConfigured && <Header />}
      <main className="app-main">
        <Routes>
          <Route path="/" element={<HomeScreen />} />
          <Route path="/recipes/:recipeId" element={<RecipeDetailScreen />} />
          <Route path="/chat" element={<ChatScreen />} />
          <Route path="/voice" element={<VoiceScreen />} />
          <Route path="*" element={<p>Page not found.</p>} />
        </Routes>
      </main>
    </div>
  );
}
