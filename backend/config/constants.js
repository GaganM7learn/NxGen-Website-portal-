const VALID_SECTIONS = [
  'A',
  'B',
  'C',
  'D',
  'E',
  'F',
  'G',
  'H',
  'I',
  'J',
  'OTHER',
];

const VALID_BRANCHES = [
  'CSE',
  'CSD+CCE',
  'AI/ML',
  'ECE',
  'ICB',
  'MECH',
];

const EXCEL_WORKSHEET_NAME = 'Student Registrations';
const EXCEL_COLUMNS = [
  'S.No',
  'Name',
  'Roll Number',
  'Email',
  'Section',
  'Branch',
  'Accepted By',
  'Registration Date',
];

module.exports = {
  VALID_SECTIONS,
  VALID_BRANCHES,
  EXCEL_WORKSHEET_NAME,
  EXCEL_COLUMNS,
};
