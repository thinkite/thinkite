import { Trans } from "@lingui/react/macro";
import { useEffect, useEffectEvent, useRef } from "react";
import { Marker, MarkerContent, MarkerIcon } from "@/components/ui/marker";
import { Spinner } from "@/components/ui/spinner";

/** Above the first message while older ones are on the service: reaching it
 *  reads them. Give it a new key per page read, or a page too short to push
 *  it out of sight would be the last. */
export function EarlierMessages({ onLoad }: { onLoad: () => void }) {
  const row = useRef<HTMLDivElement>(null);
  const load = useEffectEvent(onLoad);
  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) load();
    });
    if (row.current) observer.observe(row.current);
    return () => observer.disconnect();
  }, []);
  return (
    <Marker ref={row} className="justify-center pt-4">
      <MarkerIcon>
        <Spinner />
      </MarkerIcon>
      <MarkerContent>
        <Trans>Loading earlier messages</Trans>
      </MarkerContent>
    </Marker>
  );
}
