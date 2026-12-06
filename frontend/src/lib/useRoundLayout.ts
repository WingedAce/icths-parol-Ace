import { useEffect, useState } from "react";

import type { ProjectNode, RoundLayout } from "../types";
import { loadImage } from "./imageStore";

// Loads a migrated round's own parol drawing from Storage (it is stored under
// its own key, not under the group's id, so it is not part of the group's
// usual drawing sync).
export function useRoundLayoutImage(imageKey: string | undefined) {
  const [loaded, setLoaded] = useState<{ key: string; url: string } | null>(null);

  useEffect(() => {
    if (!imageKey) return;
    let cancelled = false;
    loadImage(imageKey)
      .then((url) => {
        if (!cancelled && url) setLoaded({ key: imageKey, url });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [imageKey]);

  return imageKey && loaded?.key === imageKey ? loaded.url : undefined;
}

// The group as the open round should see it: the group's own layout, unless
// this one round carries its own (after a developer migration whose source had
// a different zone map / pins / drawing). Identity fields stay the group's.
export function groupWithRoundLayout(
  group: ProjectNode,
  layout: RoundLayout | undefined,
  layoutImage: string | undefined,
): ProjectNode {
  if (!layout) return group;
  return {
    ...group,
    zones: layout.zones,
    pinMappings: layout.pinMappings,
    tricolorGroups: layout.tricolorGroups,
    lostZonePins: layout.lostZonePins,
    imageWidth: layout.imageWidth,
    imageHeight: layout.imageHeight,
    imageDataUrl: layout.imageKey ? layoutImage : group.imageDataUrl,
  };
}
