import { type AdapterStatus, type AllowedSummary, serviceName } from '../api.js';

export function AllowedItems({
  allowed,
  adapters,
}: {
  allowed: AllowedSummary;
  adapters?: readonly AdapterStatus[];
}) {
  return (
    <>
      <p>
        Allowed {allowed.count} {allowed.count === 1 ? 'item' : 'items'}.
      </p>
      {allowed.items.length > 0 && (
        <ul className="rows">
          {allowed.items.map(({ adapterId, label }, index) => (
            <li key={index}>
              {label} ({serviceName(adapterId, adapters)})
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
