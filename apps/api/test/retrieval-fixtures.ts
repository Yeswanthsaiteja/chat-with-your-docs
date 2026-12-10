/** Markdown handbook used by retrieval tests: distinct topics so relevant vs irrelevant questions are clear. */
export const HANDBOOK_MD = `# Northwind Employee Handbook

## Leave

Full-time employees accrue 1.75 days of paid annual leave per month, which is 21 days per year. Up to 5 unused days can be carried over into the next calendar year; anything above that expires on 31 March.

Sick leave is separate from annual leave. Employees may take up to 10 paid sick days per year, and a doctor's note is required for absences longer than 3 consecutive days.

## Benefits

Dental cover starts after 90 days of continuous employment. The company pays 80% of the dental premium and the employee pays the remaining 20%.

The pension plan matches employee contributions up to 6% of base salary. Matching contributions vest after two years of service.

## Expenses

Travel must be booked through the approved portal. Economy class is required for flights under 6 hours. Hotel costs are reimbursed up to $180 per night in major cities and $120 elsewhere.

Expense claims must be submitted within 30 days with itemised receipts. Claims are processed under policy code EXP-0420.

## Security

Laptops must use full-disk encryption and lock after 5 minutes of inactivity. Report lost devices to the IT service desk within 24 hours.
`;

export const RELEVANT_QUESTIONS = [
  "How many days of annual leave do I get per year?",
  "When does dental coverage begin?",
  "What is the hotel reimbursement limit in big cities?",
  "How much does the company match for pension?",
  "What should I do if I lose my laptop?",
  "Do I need a doctor's note for sick leave?",
];

export const IRRELEVANT_QUESTIONS = [
  "What is the capital of Mongolia?",
  "How do I bake sourdough bread?",
  "Who won the 1998 football world cup?",
  "Explain how photosynthesis works in plants.",
  "What is the boiling point of mercury?",
  "Recommend a good science fiction novel.",
];
