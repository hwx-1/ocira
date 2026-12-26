/** Local desktop status only. Neither OAuth codes nor Evose credentials belong in model snapshots. */
export interface EvoseOrigins {
  apiOrigin: string;
  webOrigin: string;
}

export interface EvoseChoice { id: string; name: string }

export interface EvoseQuota {
  summary?: { month_cost: string; month_calls: number; month_tokens: number };
  unlimited: boolean;
  periods: {
    period: string;
    consumed: string;
    remaining: string | null;
    unlimited: boolean;
    exceeded: boolean;
    percent: number;
  }[];
}

export interface EvoseStatus extends EvoseOrigins {
  linked: boolean;
  organizations: EvoseChoice[];
  corpId?: string;
  member?: string;
  quota?: EvoseQuota;
  requiresLogin?: boolean;
  storageWarning?: string;
  error?: string;
}
