export function AllowanceDial({ percent }: { percent: number | null }) {
  const caption = "Daily allowance";
  return (
    <div className="usage-reading">
      <strong>{percent === null ? "—" : Math.round(percent) + "%"}</strong>
      {percent !== null && <meter aria-label={caption} min={0} max={100} value={percent} />}
    </div>
  );
}

export function Fasteners() {
  return <div className="fasteners" aria-hidden="true"><i /><i /><i /><i /></div>;
}
