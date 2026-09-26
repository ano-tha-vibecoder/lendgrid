/** LendGrid mark: a 3×3 grid whose diagonal rises, i.e. a portfolio that grows cell by cell. */
export function Logo({ className = '', tone = 'dark' }: { className?: string; tone?: 'dark' | 'light' }) {
  const on = tone === 'light' ? '#f5d68f' : '#175a44';
  const off = tone === 'light' ? 'rgba(255,255,255,0.18)' : '#dcefe6';
  const cells = [
    [0, 0, off], [1, 0, off], [2, 0, on],
    [0, 1, off], [1, 1, on], [2, 1, off],
    [0, 2, on], [1, 2, off], [2, 2, off],
  ] as const;
  return (
    <span className={`inline-flex items-center gap-2.5 ${className}`}>
      <svg width="28" height="28" viewBox="0 0 28 28" aria-hidden="true">
        {cells.map(([x, y, fill]) => (
          <rect key={`${x}${y}`} x={x * 9.5} y={y * 9.5} width="8" height="8" rx="2" fill={fill} />
        ))}
      </svg>
      <span className={`text-lg font-bold tracking-tight ${tone === 'light' ? 'text-white' : 'text-ink'}`}>LendGrid</span>
    </span>
  );
}
