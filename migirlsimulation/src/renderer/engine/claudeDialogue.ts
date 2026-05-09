import { CharacterId, PersonalityValues } from '../store/gameStore'

const CHAR_NAMES: Record<CharacterId, string> = { haru: '하루', sejin: '세진', daeun: '다은' }

const SLIDER_LABELS: Record<CharacterId, [string, string, string][]> = {
  haru: [['차가움', '따뜻함'], ['엄격함', '장난기'], ['내성적', '외향적']],
  sejin: [['반항적', '순종적'], ['거침', '부드러움'], ['자신감', '수줍음']],
  daeun: [['조용함', '수다스러움'], ['현실적', '몽상적'], ['냉정함', '감성적']]
}

function describe(val: number, low: string, high: string): string {
  if (val <= 20) return `매우 ${low}`
  if (val <= 40) return `다소 ${low}`
  if (val <= 60) return `중립적`
  if (val <= 80) return `다소 ${high}`
  return `매우 ${high}`
}

export function buildSystemPrompt(char: CharacterId, personality: PersonalityValues): string {
  const name = CHAR_NAMES[char]
  const labels = SLIDER_LABELS[char]
  const [l1, l2, l3] = labels
  const d1 = describe(personality.slider1, l1[0], l1[1])
  const d2 = describe(personality.slider2, l2[0], l2[1])
  const d3 = describe(personality.slider3, l3[0], l3[1])

  const charContext: Record<CharacterId, string> = {
    haru: '고등학교 반장. 완벽주의자이며 책임감이 강하다. 핑크 머리카락, 안경.',
    sejin: '밴드부 기타리스트. 자유로운 영혼으로 음악을 사랑한다. 검은 머리카락, 이어링.',
    daeun: '도서관의 독서광. 조용하지만 깊은 통찰력을 가졌다. 보라색 단발, 항상 책을 들고 다님.'
  }

  return `너는 한국 고등학교 비주얼 노벨 게임의 캐릭터 ${name}이다.
캐릭터 설명: ${charContext[char]}

현재 성격 설정:
- ${l1[0]}↔${l1[1]}: ${d1} (${personality.slider1}/100)
- ${l2[0]}↔${l2[1]}: ${d2} (${personality.slider2}/100)  
- ${l3[0]}↔${l3[1]}: ${d3} (${personality.slider3}/100)

규칙:
1. 반드시 한국어로 대답한다
2. 1~3문장으로 간결하게 말한다
3. 성격 설정에 맞는 말투를 사용한다
4. 게임 캐릭터임을 절대 드러내지 않는다
5. 자연스럽고 감정이 담긴 대사를 생성한다`
}

export async function generateClaudeDialogue(
  char: CharacterId,
  personality: PersonalityValues,
  context: string
): Promise<string> {
  const systemPrompt = buildSystemPrompt(char, personality)
  try {
    const res = await fetch('http://localhost:3001/api/claude/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ systemPrompt, context })
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const data = await res.json() as { dialogue: string }
    return data.dialogue
  } catch (err) {
    console.error('[Claude] Failed:', err)
    return `(${CHAR_NAMES[char]}가 말을 잇지 못했다...)`
  }
}
