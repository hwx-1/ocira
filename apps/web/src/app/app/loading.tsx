export default function WorkspaceLoading() {
  return (
    <div className="flex h-dvh overflow-hidden bg-background">
      <div className="hidden w-[260px] shrink-0 border-r border-border bg-surface p-3 lg:block">
        <div className="space-y-2">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="h-9 animate-pulse rounded-lg bg-muted" />
          ))}
        </div>
      </div>
      <div className="flex-1 space-y-3 p-6">
        <div className="h-6 w-48 animate-pulse rounded-md bg-muted" />
        <div className="h-24 animate-pulse rounded-lg bg-muted" />
        <div className="h-24 animate-pulse rounded-lg bg-muted" />
      </div>
    </div>
  );
}
