import Link from 'next/link';
import { redirect } from 'next/navigation';

import { DemoVideo } from '@/components/ui/DemoVideo';
import { TryDemoButton } from '@/components/ui/TryDemoButton';
import { auth } from '@/lib/auth';
import { FLOWS, HIGHLIGHTS, MODULES, REPO_URL, SITE_TAGLINE } from '@/lib/site-stats';

// The guest demo action (Plaid Sandbox link plus first sync) runs as part
// of this route, so give it headroom beyond a cold Aurora resume.
export const maxDuration = 60;

// The landing page is the first thing a resume link opens, so it must
// render instantly. It deliberately never touches Postgres: auth() only
// decodes the JWT cookie, and everything else is static, so a visitor
// arriving while Aurora is paused at 0 ACU does not pay the ~14s resume.

const secondaryButton =
  'rounded-md border border-black/15 px-4 py-2 text-sm font-medium transition-colors hover:bg-black/5 dark:border-white/20 dark:hover:bg-white/5';

export default async function Home() {
  const session = await auth();
  if (session?.user) redirect('/dashboard');

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-16 px-6 py-12 sm:px-10 sm:py-20">
      <header className="flex flex-col items-start gap-5">
        <p className="text-sm font-medium opacity-70">
          Personal finance on a distributed AWS backend
        </p>
        <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">WealthOS</h1>
        <p className="max-w-2xl text-lg text-balance opacity-80">{SITE_TAGLINE}</p>
        <TryDemoButton>
          <Link href="/register" className={secondaryButton}>
            Create a free account
          </Link>
          <Link href="/login" className={secondaryButton}>
            Sign in
          </Link>
          <a href={REPO_URL} target="_blank" rel="noopener noreferrer" className={secondaryButton}>
            View the code on GitHub
          </a>
        </TryDemoButton>
        <p className="max-w-2xl text-sm opacity-70">
          The demo signs you in to a temporary guest account with a sandbox bank already linked,
          and deletes it automatically. To connect a bank yourself, Plaid Sandbox accepts{' '}
          <code className="font-mono">user_good</code> / <code className="font-mono">pass_good</code>.
        </p>
      </header>

      <main className="flex flex-col gap-16">
        <figure className="flex flex-col gap-3">
          <DemoVideo />
          <figcaption className="text-sm opacity-70">
            Recorded on this site: the guest demo, PortfolioPulse going live and stopping, and the
            Node.js and Go engines racing the same seed.
          </figcaption>
        </figure>

        <section aria-labelledby="highlights-heading" className="flex flex-col gap-5">
          <h2 id="highlights-heading" className="text-xl font-semibold tracking-tight">
            Measured, not claimed
          </h2>
          <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {HIGHLIGHTS.map((item) => (
              <li
                key={item.label}
                className="flex flex-col gap-1 rounded-xl border border-black/10 p-5 dark:border-white/15"
              >
                <span className="text-2xl font-semibold tabular-nums tracking-tight">
                  {item.value}
                </span>
                <span className="text-sm font-medium">{item.label}</span>
                <span className="text-sm opacity-70">{item.detail}</span>
              </li>
            ))}
          </ul>
        </section>

        <section aria-labelledby="modules-heading" className="flex flex-col gap-5">
          <h2 id="modules-heading" className="text-xl font-semibold tracking-tight">
            Three modules
          </h2>
          <ul className="grid grid-cols-1 gap-4 md:grid-cols-3">
            {MODULES.map((module) => (
              <li
                key={module.name}
                className="flex flex-col gap-3 rounded-xl border border-black/10 p-5 dark:border-white/15"
              >
                <h3 className="font-semibold">{module.name}</h3>
                <p className="text-sm">{module.forUser}</p>
                <p className="text-sm opacity-70">{module.underTheHood}</p>
              </li>
            ))}
          </ul>
        </section>

        <section aria-labelledby="flows-heading" className="flex flex-col gap-5">
          <h2 id="flows-heading" className="text-xl font-semibold tracking-tight">
            How it works
          </h2>
          {FLOWS.map((flow) => (
            <div key={flow.name} className="flex flex-col gap-2">
              <h3 className="text-sm font-medium opacity-70">{flow.name}</h3>
              <ol className="flex flex-wrap items-center gap-x-2 gap-y-2 text-sm">
                {flow.steps.map((step, index) => (
                  <li key={step} className="flex items-center gap-2">
                    <span className="rounded-md border border-black/10 px-2.5 py-1 dark:border-white/15">
                      {step}
                    </span>
                    {index < flow.steps.length - 1 && (
                      <span aria-hidden="true" className="opacity-50">
                        →
                      </span>
                    )}
                  </li>
                ))}
              </ol>
            </div>
          ))}
          <p className="text-sm opacity-70">
            Architecture diagrams, benchmark tables, and the cost breakdown are in the{' '}
            <a
              href={REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="underline underline-offset-4"
            >
              README
            </a>
            .
          </p>
        </section>
      </main>

      <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-black/10 pt-6 text-sm opacity-70 dark:border-white/15">
        <span>Built by Daniel</span>
        <a
          href={REPO_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="underline underline-offset-4"
        >
          Source on GitHub
        </a>
      </footer>
    </div>
  );
}
