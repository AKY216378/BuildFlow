import { Link, Route, Routes } from 'react-router';
import { HomePage } from './pages/HomePage';
import { RunPage } from './pages/RunPage';

export function App() {
  return (
    <div className="app">
      <header className="topbar">
        <Link to="/" className="brand">
          <span className="brand-mark" aria-hidden>
            ◆
          </span>
          BuildFlow
        </Link>
        <span className="tagline">AI agent workflow orchestrator</span>
      </header>
      <main className="content">
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/runs/:runId" element={<RunPage />} />
          <Route
            path="*"
            element={
              <div className="empty">
                Page not found. <Link to="/">Go home</Link>
              </div>
            }
          />
        </Routes>
      </main>
    </div>
  );
}
