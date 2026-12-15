/**
 * Extracts a person's name from multilingual document or ID text when a "Name" field
 * is present in any language (English, Bengali, Arabic, Hindi, Urdu, Spanish, French, etc.).
 * Skips parent/guardian labels such as Father's Name / Mother's Name / পিতা / মাতা.
 */
export function extractNameFromText(text: string): string | null {
  if (!text || !text.trim()) return null;

  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  // Exclude parent/relative/organization name prefixes
  const excludedPrefixes =
    /^(father|mother|husband|wife|spouse|guardian|son|daughter|company|organization|institution|bank|employer|school|college|পিতা|পিতার|মাতা|মাতার|স্বামী|স্বামীর|স্ত্রী|অভিভাবক|पिता|माता|अभिभावक|الأب|الأم|الوالد|الوالدة|padre|madre|père|mère|vater|mutter)/i;

  // Match explicit "Name" field labels in multiple languages
  const nameLabelPatterns: RegExp[] = [
    // English
    /^(?:full\s+name|applicant(?:'s)?\s+name|candidate(?:'s)?\s+name|holder(?:'s)?\s+name|card\s*holder(?:'s)?\s+name|student(?:'s)?\s+name|patient(?:'s)?\s+name|member(?:'s)?\s+name|recipient(?:'s)?\s+name|employee(?:'s)?\s+name|customer(?:'s)?\s+name|your\s+name|name)\s*[:：\-–—]\s*(.+)$/i,
    // Bengali
    /^(?:পুরো\s*নাম|পূর্ণ\s*নাম|আবেদনকারীর\s*নাম|প্রার্থীর\s*নাম|গ্রাহকের\s*নাম|নাম)\s*[:：\-–—]\s*(.+)$/u,
    // Hindi / Nepali / Marathi
    /^(?:पूरा\s*नाम|आवेदक\s*का\s*नाम|नाम)\s*[:：\-–—]\s*(.+)$/u,
    // Arabic / Urdu / Persian
    /^(?:الاسم\s*الكامل|الإسم\s*الكامل|الاسم|الإسم|نام)\s*[:：\-–—]\s*(.+)$/u,
    // Spanish / Portuguese / French / Italian / German / Indonesian / Turkish
    /^(?:nombre\s*completo|nombre|nome\s*completo|nome|nom\s*et\s*prénom|nom|nome\s*e\s*cognome|vor-\s*und\s*nachname|nama\s*lengkap|nama|adı\s*soyadı|adı|isim)\s*[:：\-–—]\s*(.+)$/iu,
    // CJK / Korean
    /^(?:姓名|氏名|お名前|名前|성명|이름)\s*[:：\-–—]\s*(.+)$/u,
    // Cyrillic
    /^(?:фио|полное\s*имя|имя)\s*[:：\-–—]\s*(.+)$/iu,
  ];

  const candidates: string[] = [];

  for (const line of lines) {
    if (excludedPrefixes.test(line)) continue;

    for (const pattern of nameLabelPatterns) {
      const match = line.match(pattern);
      if (match && match[1]) {
        const cleaned = match[1]
          .replace(/\s{2,}/g, ' ')
          .replace(/^[•\-–—|]+\s*/, '')
          .trim();

        // Ensure it looks like an actual name value and not empty punctuation or pure digits
        if (cleaned.length >= 2 && cleaned.length <= 80 && !/^\d+$/.test(cleaned)) {
          candidates.push(cleaned);
          break;
        }
      }
    }
  }

  if (candidates.length === 0) return null;

  // Prefer Latin/English name if multiple languages appear (e.g., BD NID has both বাংলা & English Name)
  // or return the first detected name cleanly.
  const latinCandidate = candidates.find((c) => /[a-zA-Z]{2,}/.test(c));
  return (latinCandidate ?? candidates[0]).slice(0, 80);
}
