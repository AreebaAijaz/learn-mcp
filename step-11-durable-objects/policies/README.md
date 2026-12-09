# Sample sales policies

Two sample companies' policies, loaded with `npm run embed` (see `scripts/embed.ts`):

- `karakoram/`: Karakoram Distribution, a wholesaler. Discounts up to 15%.
- `ravi/`: Ravi Retail, a shop. Discounts up to 8%: the lower limit.

Each file is one document. Every numbered rule is one passage, and its line
number in the file is the citation, so keep one rule per line. Change a rule,
then run `npm run embed` again: the document is replaced, never duplicated.
`evals/retrieval.json` names documents and lines from these files, so update
it when a rule moves.
