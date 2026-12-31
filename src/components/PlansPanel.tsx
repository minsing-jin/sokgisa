import { useEffect, useState } from 'react';
import {
  formatQuota,
  getStoredAccountId,
  restoreAccountId,
  type BillingConfig,
  type QuotaStatus,
} from '../services/account';

interface PaddleGlobal {
  Environment: { set(env: 'sandbox' | 'production'): void };
  Initialize(opts: { token: string; eventCallback?: (ev: { name?: string }) => void }): void;
  Checkout: {
    open(opts: {
      items: Array<{ priceId: string; quantity: number }>;
      customData?: Record<string, string>;
      settings?: { locale?: string; displayMode?: 'overlay' | 'inline' };
    }): void;
  };
}

declare global {
  interface Window {
    Paddle?: PaddleGlobal;
  }
}

let paddleReady: Promise<PaddleGlobal | null> | null = null;

/** Loads Paddle.js once and initializes it with the public client-side token. */
function loadPaddle(config: BillingConfig, onCompleted: () => void): Promise<PaddleGlobal | null> {
  const token = config.paddle.clientToken;
  if (!token) return Promise.resolve(null);
  paddleReady ??= new Promise((resolve) => {
    const script = document.createElement('script');
    script.src = 'https://cdn.paddle.com/paddle/v2/paddle.js';
    script.onload = () => {
      const paddle = window.Paddle;
      if (!paddle) return resolve(null);
      if (config.paddle.environment === 'sandbox') paddle.Environment.set('sandbox');
      paddle.Initialize({
        token,
        eventCallback: (ev) => {
          if (ev.name === 'checkout.completed') onCompleted();
        },
      });
      resolve(paddle);
    };
    script.onerror = () => resolve(null);
    document.head.appendChild(script);
  });
  return paddleReady;
}

interface PlansPanelProps {
  open: boolean;
  quota: QuotaStatus | null;
  billing: BillingConfig | null;
  onClose: () => void;
  onPaid: () => void;
}

export function PlansPanel({ open, quota, billing, onClose, onPaid }: PlansPanelProps) {
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (open && billing) void loadPaddle(billing, onPaid);
  }, [open, billing, onPaid]);

  if (!open) return null;

  const checkout = async (planId: 'starter' | 'pro' | 'studio' | 'topup') => {
    const priceId = billing?.paddle.prices[planId];
    const accountId = getStoredAccountId();
    if (!billing || !priceId || !accountId) {
      setNotice('결제가 아직 연결되지 않았습니다. (Paddle 가격 ID 미설정)');
      return;
    }
    const paddle = await loadPaddle(billing, onPaid);
    if (!paddle) {
      setNotice('결제 모듈을 불러오지 못했습니다.');
      return;
    }
    paddle.Checkout.open({
      items: [{ priceId, quantity: 1 }],
      customData: { account_id: accountId },
      settings: { locale: 'ko', displayMode: 'overlay' },
    });
  };

  const paid = (billing?.plans ?? []).filter((p) => p.id !== 'trial');
  // A second checkout would create a second subscription and bill twice
  const subscribed = Boolean(billing?.plans.find((p) => p.id === quota?.plan)?.recurring);

  const copyKey = async () => {
    const id = getStoredAccountId();
    if (!id) return;
    await navigator.clipboard.writeText(id);
    setNotice('이용 키를 복사했습니다. 다른 기기나 브라우저에서 이 키를 입력하면 쿼타가 이어집니다.');
  };

  const restoreKey = () => {
    const key = window.prompt('복사해 둔 이용 키를 붙여넣으세요.');
    if (key === null) return;
    if (!restoreAccountId(key)) {
      setNotice('이용 키 형식이 아닙니다.');
      return;
    }
    setNotice('이용 키를 바꿨습니다.');
    onPaid();
  };

  return (
    <div className="plans-backdrop" role="dialog" aria-label="요금제" onClick={onClose}>
      <div className="plans-sheet" onClick={(e) => e.stopPropagation()}>
        <header className="plans-head">
          <div>
            <h2>요금제</h2>
            <p>
              내 API 키(BYOK)는 언제나 무료입니다. 키 없이 바로 쓰려면 쿼타를 구매하세요.
            </p>
          </div>
          <button type="button" className="txt" onClick={onClose} aria-label="닫기">
            닫기
          </button>
        </header>

        {quota && (
          <div className="plans-balance">
            <span>남은 쿼타</span>
            <b className="mono">{formatQuota(quota.remainingSec)}</b>
            <span className="plans-plan">{billing?.plans.find((p) => p.id === quota.plan)?.name ?? quota.plan}</span>
            {quota.periodEndsAt && (
              <span className="plans-renew">
                갱신 {new Date(quota.periodEndsAt).toLocaleDateString('ko-KR')}
              </span>
            )}
          </div>
        )}

        <div className="plans-grid">
          {paid.map((plan) => (
            <article key={plan.id} className={`plan-card${plan.id === 'pro' ? ' featured' : ''}`}>
              <h3>{plan.name}</h3>
              <p className="plan-price">
                <b>{plan.priceKrw.toLocaleString('ko-KR')}원</b>
                <span>{plan.recurring ? '/월' : '/1회'}</span>
              </p>
              <p className="plan-quota">
                {formatQuota(plan.quotaSec)} {plan.recurring ? '· 매월 갱신' : '· 소진 시까지 유지'}
              </p>
              <button
                type="button"
                className="plan-buy"
                disabled={plan.recurring && subscribed}
                onClick={() => void checkout(plan.id as 'starter' | 'pro' | 'studio' | 'topup')}
              >
                {!plan.recurring ? '충전하기' : !subscribed ? '구독하기' : plan.id === quota?.plan ? '이용 중' : '해지 후 변경'}
              </button>
            </article>
          ))}
        </div>

        {notice && <p className="plans-notice">{notice}</p>}

        <div className="plans-account">
          <button type="button" className="txt" onClick={() => void copyKey()}>
            내 이용 키 복사
          </button>
          <button type="button" className="txt" onClick={restoreKey}>
            이용 키 입력
          </button>
          {subscribed &&
            (billing?.portalUrl ? (
              <a href={billing.portalUrl} target="_blank" rel="noreferrer">
                구독 관리·해지
              </a>
            ) : (
              <span>해지는 결제 영수증 메일의 구독 관리 링크에서 할 수 있습니다.</span>
            ))}
        </div>

        <footer className="plans-foot">
          <a href="/about.html" target="_blank" rel="noreferrer">
            서비스 소개
          </a>
          {billing?.paddle.environment === 'sandbox' && (
            <span className="plans-sandbox">테스트 결제 환경 (Paddle Sandbox)</span>
          )}
          {billing?.sponsorUrl && (
            <a href={billing.sponsorUrl} target="_blank" rel="noreferrer">
              ☕ 커피 한 잔 후원하기
            </a>
          )}
        </footer>
      </div>
    </div>
  );
}
