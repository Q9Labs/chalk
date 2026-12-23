package captionworker

import "strings"

const (
	// sonioxPhraseEnd is the token that closes a phrase when endpoint detection is on.
	sonioxPhraseEnd = "<end>"
	sonioxOriginal  = "original"
	sonioxTranslate = "translation"
)

type sonioxToken struct {
	Text              string `json:"text"`
	Final             bool   `json:"is_final"`
	TranslationStatus string `json:"translation_status"`
}

// sonioxPhrase keeps the settled words of the phrase being spoken. Each response
// repeats the unsettled ones, so those are read afresh every time.
type sonioxPhrase struct {
	original   string
	translated string
}

func (p *sonioxPhrase) add(tokens []sonioxToken, heard func(Phrase)) {
	var unsettled sonioxPhrase
	for _, token := range tokens {
		switch {
		case token.Text == sonioxPhraseEnd:
			p.finish(heard)
		case token.Final:
			p.append(token)
		default:
			unsettled.append(token)
		}
	}
	current := Phrase{Original: strings.TrimSpace(p.original + unsettled.original), Translated: strings.TrimSpace(p.translated + unsettled.translated)}
	if current != (Phrase{}) {
		heard(current)
	}
}

// append counts speech that is already in the target language as both, because Soniox does not translate it.
func (p *sonioxPhrase) append(token sonioxToken) {
	if token.TranslationStatus != sonioxTranslate {
		p.original += token.Text
	}
	if token.TranslationStatus != sonioxOriginal {
		p.translated += token.Text
	}
}

func (p *sonioxPhrase) finish(heard func(Phrase)) {
	done := Phrase{Original: strings.TrimSpace(p.original), Translated: strings.TrimSpace(p.translated)}
	*p = sonioxPhrase{}
	if done != (Phrase{}) {
		done.Final = true
		heard(done)
	}
}
