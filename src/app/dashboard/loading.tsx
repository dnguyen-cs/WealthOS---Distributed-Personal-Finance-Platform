import { PageSkeleton } from '@/components/ui/PageSkeleton';

export default function DashboardLoading() {
  return <PageSkeleton title="Dashboard" cards={3} />;
}
