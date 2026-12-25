/** Web entry point: Amplify `<Authenticator>` gates the router. */

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { Authenticator } from '@aws-amplify/ui-react';
import '@aws-amplify/ui-react/styles.css';
import './index.css';
import App from './web/App';
import { isConfigured } from './config';
import { configureAuth } from './auth';

if (isConfigured) configureAuth();

const content = isConfigured ? (
  // Email sign-up + confirmation flows all default (contract); login by email.
  <Authenticator loginMechanism="email">
    <App />
  </Authenticator>
) : (
  <App />
);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <Authenticator.Provider>{content}</Authenticator.Provider>
    </BrowserRouter>
  </StrictMode>,
);
