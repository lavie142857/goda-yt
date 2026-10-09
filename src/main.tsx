import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'

// Apply the saved/system theme before the first paint so dark-mode users don't
// get a flash of the light theme (App keeps it in sync afterwards).
const savedTheme = localStorage.getItem('theme')
document.documentElement.setAttribute(
  'data-theme',
  savedTheme === 'dark' || savedTheme === 'light'
    ? savedTheme
    : window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
)

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
