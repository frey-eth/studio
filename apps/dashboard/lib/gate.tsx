/** Shown while the sign-in check runs, or when the API cannot be reached. */
export function Gate({ problem, retry }: { problem: string; retry: () => void }) {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-3 p-4 text-zinc-400">
      <p>{problem || 'Đang tải…'}</p>
      {problem && (
        <button className="btn-ghost" onClick={retry}>
          Thử lại
        </button>
      )}
    </main>
  );
}
