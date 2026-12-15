-- Install once in the isolated target PDB after DBA review. The trusted
-- DB_MCP_GUARD schema needs direct SELECT on SYS.DBA_TRIGGERS and
-- SYS.DBA_CONSTRAINTS. Only grant EXECUTE on this function to the writer.
CREATE OR REPLACE FUNCTION DB_MCP_GUARD.WRITE_ALLOWED(p_owner VARCHAR2, p_table VARCHAR2)
RETURN NUMBER AUTHID DEFINER IS
  blocked NUMBER;
BEGIN
  SELECT COUNT(*) INTO blocked FROM SYS.DBA_TRIGGERS g
    WHERE g.table_owner=p_owner AND g.table_name=p_table;
  IF blocked > 0 THEN RETURN 0; END IF;
  SELECT COUNT(*) INTO blocked FROM SYS.DBA_CONSTRAINTS r JOIN SYS.DBA_CONSTRAINTS u
    ON u.owner=r.r_owner AND u.constraint_name=r.r_constraint_name
    WHERE u.owner=p_owner AND u.table_name=p_table AND r.delete_rule IN ('CASCADE','SET NULL');
  IF blocked > 0 THEN RETURN 0; END IF;
  RETURN 1;
END;
/
