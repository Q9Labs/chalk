package postgres

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/pagination"
	"github.com/q9labs/chalk/apps/api/internal/spaces"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

func (r SpaceRepository) ListSpaces(ctx context.Context, tenantID utilities.ID, page pagination.PageRequest) (spaces.SpaceList, error) {
	return r.ListSpacesFiltered(ctx, tenantID, page, spaces.ListOptions{})
}

func (r SpaceRepository) ListSpacesFiltered(ctx context.Context, tenantID utilities.ID, page pagination.PageRequest, options spaces.ListOptions) (spaces.SpaceList, error) {
	// Each row comes with the time its order sorts by, which a next page's cursor carries.
	var rows []spaceListRow
	if options.Order == spaces.ListOrderActive {
		found, err := r.queries.ListTenantSpacesByActivity(ctx, listTenantSpacesByActivityParams(tenantID, page, options.Archived))
		if err != nil {
			return spaces.SpaceList{}, fmt.Errorf("list spaces by activity: %w", err)
		}
		for _, row := range found {
			rows = append(rows, spaceListRow{space: row.Space, sortedAt: row.ActiveAt.Time})
		}
	} else {
		found, err := r.queries.ListTenantSpaces(ctx, listTenantSpacesParams(tenantID, page, options.Archived))
		if err != nil {
			return spaces.SpaceList{}, fmt.Errorf("list spaces: %w", err)
		}
		for _, row := range found {
			rows = append(rows, spaceListRow{space: row, sortedAt: row.CreatedAt.Time})
		}
	}

	size := page.Size()
	hasMore := len(rows) > size
	if hasMore {
		rows = rows[:size]
	}

	list := spaces.SpaceList{
		Spaces: make([]spaces.Space, 0, len(rows)),
		Page:   pagination.Page{PageSize: size, HasMore: hasMore},
	}
	for _, row := range rows {
		list.Spaces = append(list.Spaces, mapSpace(row.space))
	}
	if err := r.loadSpaceRoles(ctx, tenantID, list.Spaces); err != nil {
		return spaces.SpaceList{}, err
	}
	if hasMore && len(rows) > 0 {
		last := rows[len(rows)-1]
		list.Page.NextCursor = &pagination.Cursor{CreatedAt: last.sortedAt, ID: utilities.IDFromBytes(last.space.ID.Bytes), Order: options.Order.CursorOrder()}
	}

	return list, nil
}

// loadSpaceRoles sets the roles of a page of one Tenant's Spaces with one query, however long the page is.
func (r SpaceRepository) loadSpaceRoles(ctx context.Context, tenantID utilities.ID, page []spaces.Space) error {
	if len(page) == 0 {
		return nil
	}
	ids := make([]pgtype.UUID, 0, len(page))
	for _, space := range page {
		ids = append(ids, uuid(space.ID))
	}
	rows, err := r.queries.ListRolesForSpaces(ctx, sqlc.ListRolesForSpacesParams{TenantID: uuid(tenantID), SpaceIds: ids})
	if err != nil {
		return fmt.Errorf("list roles for spaces: %w", err)
	}
	roles := make(map[utilities.ID][]spaces.Role, len(page))
	for _, row := range rows {
		role := mapSpaceRole(row)
		roles[role.SpaceID] = append(roles[role.SpaceID], role)
	}
	for i := range page {
		page[i].Roles = roles[page[i].ID]
		if page[i].Roles == nil {
			page[i].Roles = []spaces.Role{}
		}
	}
	return nil
}

type spaceListRow struct {
	space    sqlc.Space
	sortedAt time.Time
}
