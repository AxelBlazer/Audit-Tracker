const DISPLAY_TIME_ZONE = 'Asia/Kolkata';
const OFFSET_SQL = "'+5 hours', '+30 minutes'";
const SQLITE_LOCAL_TIMESTAMP = `datetime(timestamp, ${OFFSET_SQL})`;
const SQLITE_LOCAL_DATE = `date(timestamp, ${OFFSET_SQL})`;
const SQLITE_LOCAL_NOW = `date('now', ${OFFSET_SQL})`;

module.exports = {
  DISPLAY_TIME_ZONE,
  SQLITE_LOCAL_TIMESTAMP,
  SQLITE_LOCAL_DATE,
  SQLITE_LOCAL_NOW
};
