import { useEffect, useState, type ReactNode } from 'react';
import { readHealth, type Health } from './health.ts';
import './start-page.css';

/** Not a product screen: it shows that the web application and the server run. */
export function StartPage(): ReactNode {
  // Undefined until the server has answered or failed to.
  const [health, setHealth] = useState<Health | null>();
  useEffect(() => {
    void readHealth().then(setHealth);
  }, []);

  return (
    <main className="start">
      <header className="start-name">
        <h1>Billing desk</h1>
        <p className="start-notice">Invented data only</p>
      </header>
      <section className="start-facts" aria-label="State of the programs" aria-live="polite">
        <p>Build: {health?.build ?? 'unknown'}</p>
        <ServerState health={health} />
      </section>
    </main>
  );
}

function ServerState({ health }: { health: Health | null | undefined }): ReactNode {
  if (health === undefined) return <p>Server: checking</p>;
  return health ? (
    <p className="start-server is-up">
      <Icon path="M3 8.5l3.5 3.5L13 4.5" />
      Server: answers
    </p>
  ) : (
    <p className="start-server is-down">
      <Icon path="M4 4l8 8M12 4l-8 8" />
      Server: no answer
    </p>
  );
}

const Icon = ({ path }: { path: string }): ReactNode => (
  <svg className="start-icon" viewBox="0 0 16 16" aria-hidden="true">
    <path d={path} />
  </svg>
);
