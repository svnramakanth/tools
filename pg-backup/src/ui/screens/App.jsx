import React from 'react';
import { followLink, toolSegments, toolUrl, useLocation } from '../../../../src/ui/navigation.mjs';
import RunScreen from './RunScreen.jsx';
import { SchemaScreenWithProvider as SchemaScreen } from './SchemaScreen.jsx';
import HistoryScreen from './HistoryScreen.jsx';
import SettingsScreen from './SettingsScreen.jsx';
import LogViewerScreen from './LogViewerScreen.jsx';
import { getHomeUrl, isLogsPath } from '../lib/runtime.js';

const TABS = [
  { id: 'run', label: 'Run' },
  { id: 'schema', label: 'Schema' },
  { id: 'history', label: 'History' },
  { id: 'settings', label: 'Settings' },
];

export default function App() {
  const { pathname } = useLocation();
  const home = getHomeUrl();
  const [tab] = toolSegments(pathname, home);
  if (isLogsPath(pathname)) return <LogViewerScreen />;
  const active = TABS.some((t) => t.id === tab) ? tab : 'run';

  return (
    <div className="container">
      <div className="topbar">
        <div className="brand">
          <div className="logo" aria-hidden="true" />
          <div>
            <h1>pg-backup</h1>
            <div className="subtitle">
              Local, real PostgreSQL backups via <span className="mono">pg_dump</span> + <span className="mono">psql</span>
            </div>
          </div>
        </div>
      </div>

      <div className="panel">
        <div className="panel-header">
          <nav className="tabs" aria-label="Sections">
            {TABS.map((t) => {
              const href = toolUrl(home, [t.id]);
              return <a key={t.id} className="tab" href={href} aria-selected={active === t.id} aria-current={active === t.id ? 'page' : undefined} onClick={(event) => followLink(event, href)}>{t.label}</a>;
            })}
          </nav>
          <div className="toolbar">
            <span className="badge">UI (React)</span>
          </div>
        </div>

        <div className="panel-body">
          {active === 'run' && <RunScreen />}
          {active === 'schema' && <SchemaScreen />}
          {active === 'history' && <HistoryScreen />}
          {active === 'settings' && <SettingsScreen />}
        </div>
      </div>
    </div>
  );
}
