import { useState } from 'react';

// v3 adds the Google Drive item. Completed v2 checklists never acknowledge it, so v2 is not read.
export const ONBOARDING_STORAGE_KEY = 'scopemcp.onboarding.v3';
const storageKey = ONBOARDING_STORAGE_KEY;
const items = [
  'Claude와 ChatGPT 설정에서 Notion 내장 커넥터를 끄세요. 내장 커넥터는 ScopeMCP 범위를 거치지 않습니다.',
  'Claude와 ChatGPT 설정에서 Google Drive 내장 커넥터를 끄세요. 내장 커넥터는 ScopeMCP 범위를 거치지 않습니다.',
  'Claude와 ChatGPT의 통합 검색을 끄세요. 통합 검색은 연결된 서비스 전체를 검색할 수 있습니다.',
  'Claude와 ChatGPT의 교차 채팅 메모리를 끄세요. 다른 대화의 내용이 이 대화로 넘어올 수 있습니다.',
  'ScopeMCP 사용자 지정 커넥터만 사용하세요.',
];

export function OnboardingChecklist() {
  const [checked, setChecked] = useState(() => {
    try {
      return localStorage.getItem(storageKey) ?? '';
    } catch {
      return '';
    }
  });

  function toggle(index: number, value: boolean) {
    const next = items
      .map((_, i) => (i === index ? (value ? '1' : '0') : (checked[i] ?? '0')))
      .join('');
    setChecked(next);
    try {
      localStorage.setItem(storageKey, next);
    } catch {
      // The current page can still keep track of the checklist.
    }
  }

  return (
    <section>
      <h2>보호 경계 체크리스트</h2>
      <ul>
        {items.map((item, index) => (
          <li key={item}>
            <label>
              <input
                type="checkbox"
                checked={checked[index] === '1'}
                onChange={(event) => toggle(index, event.target.checked)}
              />
              {item}
            </label>
          </li>
        ))}
      </ul>
      <p>이미 대화나 메모리에 나온 내용은 회수되지 않습니다.</p>
    </section>
  );
}
