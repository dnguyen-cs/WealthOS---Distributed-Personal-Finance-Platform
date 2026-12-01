import { SlowNotice } from '@/components/ui/SlowNotice';

// Loading skeleton for the dashboard routes, shaped like the real pages
// (same container, header, and card rhythm) so nothing jumps when the
// data arrives.
export function PageSkeleton({ title, cards = 3 }: { title: string; cards?: number }) {
  return (
    <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-8 p-6 sm:p-10">
      <header className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        <SlowNotice />
      </header>
      <div aria-hidden="true" className="flex flex-col gap-6">
        {Array.from({ length: cards }, (_, index) => (
          <div
            key={index}
            className="flex animate-pulse flex-col gap-3 rounded-xl border border-black/10 p-5 dark:border-white/15"
          >
            <div className="h-4 w-1/3 rounded bg-black/10 dark:bg-white/10" />
            <div className="h-3 w-2/3 rounded bg-black/5 dark:bg-white/5" />
            <div className="h-3 w-1/2 rounded bg-black/5 dark:bg-white/5" />
          </div>
        ))}
      </div>
    </div>
  );
}
